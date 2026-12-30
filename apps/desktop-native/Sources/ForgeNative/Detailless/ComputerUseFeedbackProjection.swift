import AppKit
import Foundation

/// Pure projection for Computer Use live visual preview & action-step feedback.
/// Extracts structured step state, optional target context, normalized coordinates,
/// and bounded screenshot previews from existing `AgentLiveActivityEvent` streams
/// without leaking raw tool IDs or internal JSON payloads.
enum ComputerUseFeedbackProjection {
  enum ActionKind: String, Equatable {
    case screenshot
    case observe
    case press
    case type
    case key
    case scroll
    case navigate
    case generic

    var iconSystemName: String {
      switch self {
      case .screenshot: return "photo"
      case .observe: return "eye"
      case .press: return "bolt"
      case .type: return "pencil"
      case .key: return "square.and.pencil"
      case .scroll: return "arrow.up"
      case .navigate: return "globe"
      case .generic: return "cpu"
      }
    }

    var localizedTitle: String {
      switch self {
      case .screenshot: return L10n.t("computerUse.action.screenshot")
      case .observe: return L10n.t("computerUse.action.observe")
      case .press: return L10n.t("computerUse.action.press")
      case .type: return L10n.t("computerUse.action.type")
      case .key: return L10n.t("computerUse.action.key")
      case .scroll: return L10n.t("computerUse.action.scroll")
      case .navigate: return L10n.t("computerUse.action.navigate")
      case .generic: return L10n.t("computerUse.action.generic")
      }
    }
  }

  struct NormalizedPoint: Equatable {
    let x: Double
    let y: Double

    var clampedX: Double { min(max(x, 0.04), 0.96) }
    var clampedY: Double { min(max(y, 0.04), 0.96) }
  }

  enum PreviewSource: Equatable {
    case dataURL(String)
    case localFile(String)
  }

  struct Step: Identifiable, Equatable {
    let id: String
    let eventSeq: Int?
    let kind: ActionKind
    let title: String
    let targetSummary: String?
    let status: String
    let durationLabel: String?
    let coordinate: NormalizedPoint?
    let previewSource: PreviewSource?

    var isRunning: Bool {
      status == "running" || status == "output"
    }

    var isCompleted: Bool {
      status == "completed"
    }

    var isFailed: Bool {
      status == "failed" || status == "unknown"
    }

    var coordinateLabel: String? {
      guard let coordinate else { return nil }
      let pctX = Int((coordinate.clampedX * 100.0).rounded())
      let pctY = Int((coordinate.clampedY * 100.0).rounded())
      return "\(pctX)%, \(pctY)%"
    }
  }

  enum LockState: Equatable {
    case idle
    case controlling
    case takingOver
    case handedOff
    case completed
    case failed

    var isLockedOrStopping: Bool {
      self == .controlling || self == .takingOver
    }
  }

  struct Snapshot: Equatable {
    let steps: [Step]
    let totalCount: Int
    let completedCount: Int
    let failedCount: Int
    let isActive: Bool
    let activeStep: Step?
    let latestPreviewSource: PreviewSource?
    let activeTarget: String?
    let activeAppName: String?
    let isExternalDesktop: Bool
    let lockState: LockState
    let actionSummary: String?
    let takeoverRequested: Bool

    var hasSteps: Bool { !steps.isEmpty }

    var progressLabel: String? {
      guard totalCount > 0 else { return nil }
      if isActive {
        let current = min(totalCount, completedCount + failedCount + 1)
        return "\(current)/\(totalCount)"
      }
      return "\(totalCount)"
    }
  }

  struct DisplaySelection: Equatable {
    let step: Step?
    let previewSource: PreviewSource?
    let isPinnedHistorical: Bool
  }

  /// Resolves which step and screenshot frame the preview stage should render.
  /// When `selectedStepId` matches a step in `snapshot.steps` that differs from the
  /// active step, the stage pins to that step's frame/coordinate for inspection.
  static func resolveDisplaySelection(
    snapshot: Snapshot,
    selectedStepId: String?
  ) -> DisplaySelection {
    if let selectedStepId,
      let pinned = snapshot.steps.first(where: { $0.id == selectedStepId }),
      pinned.id != snapshot.activeStep?.id
    {
      return DisplaySelection(
        step: pinned,
        previewSource: pinned.previewSource ?? snapshot.latestPreviewSource,
        isPinnedHistorical: true
      )
    }
    return DisplaySelection(
      step: snapshot.activeStep,
      previewSource: snapshot.latestPreviewSource,
      isPinnedHistorical: false
    )
  }

  private static let maxDisplayedSteps = 6
  private static let maxDataURLBytes = 2_000_000
  private static let maxTargetLength = 64

  static func isComputerUseEvent(_ event: AgentLiveActivityEvent) -> Bool {
    guard event.phase == "tool" else { return false }
    let label = event.label.lowercased()
    if label == "computer"
      || label.hasPrefix("computer.")
      || label.hasPrefix("plugin.computer.")
      || label.hasPrefix("desktop_")
      || label.hasPrefix("desktop.")
      || label.hasPrefix("browser_")
      || label.hasPrefix("browser.")
    {
      return true
    }
    if label == "plugin_action_execute", let detail = event.detail?.lowercased() {
      if detail.contains("computer") || detail.contains("desktop_") || detail.contains("browser_") {
        return true
      }
    }
    if label == "plugin_action_execute", let output = event.output?.lowercased() {
      if output.contains("\"pluginid\":\"computer\"")
        || output.contains("\"plugin_id\":\"computer\"")
        || output.contains("desktop_screenshot")
        || output.contains("desktop_observe")
        || output.contains("desktop_press")
        || output.contains("desktop_type_text")
      {
        return true
      }
    }
    return false
  }

  static func isExternalDesktopEvent(_ event: AgentLiveActivityEvent) -> Bool {
    guard isComputerUseEvent(event) else { return false }
    let label = event.label.lowercased()
    let detail = event.detail?.lowercased() ?? ""
    let output = event.output?.lowercased() ?? ""
    if label.hasPrefix("desktop_") || label.hasPrefix("desktop.") { return true }
    if detail.contains("desktop_") || detail.contains("desktop.") { return true }
    if output.contains("desktop_screenshot")
      || output.contains("desktop_observe")
      || output.contains("desktop_press")
      || output.contains("desktop_type_text")
      || output.contains("\"appname\"")
      || output.contains("\"app_name\"")
    {
      return true
    }
    if (label.hasPrefix("browser_") || label.hasPrefix("browser."))
      && !detail.contains("desktop_")
    {
      return false
    }
    return label == "computer" || label.hasPrefix("computer.") || label.hasPrefix("plugin.computer.")
  }

  static func resolveLockState(
    hasSteps: Bool,
    isActive: Bool,
    failedCount: Int,
    activeStepFailed: Bool,
    takeoverRequested: Bool
  ) -> LockState {
    if !hasSteps {
      return takeoverRequested ? .handedOff : .idle
    }
    if takeoverRequested {
      return isActive ? .takingOver : .handedOff
    }
    if isActive {
      return .controlling
    }
    if failedCount > 0 && activeStepFailed {
      return .failed
    }
    return .completed
  }

  static func emptySnapshot(takeoverRequested: Bool = false) -> Snapshot {
    Snapshot(
      steps: [],
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
      isActive: false,
      activeStep: nil,
      latestPreviewSource: nil,
      activeTarget: nil,
      activeAppName: nil,
      isExternalDesktop: false,
      lockState: takeoverRequested ? .handedOff : .idle,
      actionSummary: nil,
      takeoverRequested: takeoverRequested
    )
  }

  static func snapshot(
    from events: [AgentLiveActivityEvent]?,
    takeoverRequested: Bool = false
  ) -> Snapshot {
    guard let events, !events.isEmpty else {
      return emptySnapshot(takeoverRequested: takeoverRequested)
    }

    let matching = events.filter(isComputerUseEvent)
    guard !matching.isEmpty else {
      return emptySnapshot(takeoverRequested: takeoverRequested)
    }

    let allSteps = matching.map(step(from:))
    let completedCount = allSteps.filter(\.isCompleted).count
    let failedCount = allSteps.filter(\.isFailed).count
    let activeStep = allSteps.last(where: \.isRunning) ?? allSteps.last
    let isActive = allSteps.contains(where: \.isRunning)
    let latestPreview = allSteps.last(where: { $0.previewSource != nil })?.previewSource
    let activeTarget = activeStep?.targetSummary ?? allSteps.last(where: { $0.targetSummary != nil })?.targetSummary

    let activeEvent = matching.last(where: { $0.status == "running" || $0.status == "output" }) ?? matching.last
    let activeAppName = activeEvent.flatMap { extractAppName(payload: parseJSONObject(from: $0.output)) }
      ?? matching.reversed().compactMap { extractAppName(payload: parseJSONObject(from: $0.output)) }.first
    let isExternalDesktop = matching.contains(where: isExternalDesktopEvent)

    let lockState = resolveLockState(
      hasSteps: true,
      isActive: isActive,
      failedCount: failedCount,
      activeStepFailed: activeStep?.isFailed == true,
      takeoverRequested: takeoverRequested
    )

    let summaryTarget = activeAppName ?? activeTarget
    let actionSummary: String?
    if let stepTitle = activeStep?.title {
      if let summaryTarget, !summaryTarget.isEmpty {
        actionSummary = "\(summaryTarget) · \(stepTitle)"
      } else {
        actionSummary = stepTitle
      }
    } else {
      actionSummary = summaryTarget
    }

    return Snapshot(
      steps: Array(allSteps.suffix(maxDisplayedSteps)),
      totalCount: allSteps.count,
      completedCount: completedCount,
      failedCount: failedCount,
      isActive: isActive,
      activeStep: activeStep,
      latestPreviewSource: latestPreview,
      activeTarget: activeTarget,
      activeAppName: activeAppName,
      isExternalDesktop: isExternalDesktop,
      lockState: lockState,
      actionSummary: actionSummary,
      takeoverRequested: takeoverRequested
    )
  }

  static func step(from event: AgentLiveActivityEvent) -> Step {
    let payload = parseJSONObject(from: event.output)
    let actionHint = extractActionHint(label: event.label, detail: event.detail, payload: payload)
    let kind = classifyActionKind(actionHint)
    let targetSummary = extractTargetSummary(payload: payload, detail: event.detail)
    let coordinate = extractNormalizedCoordinate(payload: payload)
    let previewSource = extractPreviewSource(payload: payload)

    return Step(
      id: event.id,
      eventSeq: event.eventSeq,
      kind: kind,
      title: kind.localizedTitle,
      targetSummary: targetSummary,
      status: event.status,
      durationLabel: event.durationLabel,
      coordinate: coordinate,
      previewSource: previewSource
    )
  }

  /// Computes the aspect-fit image rectangle inside a container so coordinate reticles
  /// align to the actual screenshot pixels instead of drifting into letterbox margins.
  static func fittedImageRect(imageSize: CGSize, in containerSize: CGSize) -> CGRect? {
    guard imageSize.width > 0, imageSize.height > 0,
      containerSize.width > 0, containerSize.height > 0
    else { return nil }
    let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
    let width = imageSize.width * scale
    let height = imageSize.height * scale
    let originX = (containerSize.width - width) * 0.5
    let originY = (containerSize.height - height) * 0.5
    return CGRect(x: originX, y: originY, width: width, height: height)
  }

  /// Maps a normalized screenshot coordinate onto the fitted image frame inside a container.
  static func reticlePoint(
    for point: NormalizedPoint,
    imageSize: CGSize,
    in containerSize: CGSize
  ) -> CGPoint {
    if let rect = fittedImageRect(imageSize: imageSize, in: containerSize) {
      return CGPoint(
        x: rect.minX + rect.width * point.clampedX,
        y: rect.minY + rect.height * point.clampedY
      )
    }
    return CGPoint(
      x: containerSize.width * point.clampedX,
      y: containerSize.height * point.clampedY
    )
  }

  /// Concise single-line label for compact live pills inside streaming bubbles.
  static func compactLiveLabel(from events: [AgentLiveActivityEvent]?) -> String? {
    let snap = snapshot(from: events)
    guard snap.isActive, let step = snap.activeStep else { return nil }
    if let target = step.targetSummary, !target.isEmpty {
      return "\(step.title) · \(target)"
    }
    return step.title
  }

  /// Decodes a `PreviewSource` into an `NSImage` with strict bounds checks.
  static func loadPreviewImage(from source: PreviewSource?) -> NSImage? {
    guard let source else { return nil }
    switch source {
    case .dataURL(let raw):
      guard raw.count <= maxDataURLBytes,
        raw.hasPrefix("data:image/"),
        let commaIndex = raw.firstIndex(of: ",")
      else { return nil }
      let header = raw[..<commaIndex].lowercased()
      guard header.contains(";base64") else { return nil }
      let base64 = String(raw[raw.index(after: commaIndex)...])
      guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters),
        let image = NSImage(data: data),
        image.size.width > 0,
        image.size.height > 0
      else { return nil }
      return image
    case .localFile(let path):
      let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
      guard trimmed.hasPrefix("/"),
        FileManager.default.fileExists(atPath: trimmed),
        let image = NSImage(contentsOfFile: trimmed),
        image.size.width > 0,
        image.size.height > 0
      else { return nil }
      return image
    }
  }

  // MARK: - Helpers

  private static func parseJSONObject(from raw: String?) -> [String: Any]? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
      raw.hasPrefix("{"),
      let data = raw.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    if let result = obj["result"] as? [String: Any] {
      return result
    }
    return obj
  }

  private static func extractActionHint(
    label: String,
    detail: String?,
    payload: [String: Any]?
  ) -> String {
    if let action = (payload?["actionId"] as? String)
      ?? (payload?["action_id"] as? String)
      ?? (payload?["action"] as? String)
      ?? (payload?["capability"] as? String),
      !action.isEmpty
    {
      return action.lowercased()
    }
    let loweredLabel = label.lowercased()
    if loweredLabel != "plugin_action_execute" && loweredLabel != "computer" {
      return loweredLabel
    }
    return detail?.lowercased() ?? loweredLabel
  }

  private static func classifyActionKind(_ hint: String) -> ActionKind {
    if hint.contains("screenshot") || hint.contains("capture") {
      return .screenshot
    }
    if hint.contains("observe") || hint.contains("elements") || hint.contains("snapshot") {
      return .observe
    }
    if hint.contains("press") || hint.contains("click") || hint.contains("tap") || hint.contains("select_rows") {
      return .press
    }
    if hint.contains("type_text") || hint.contains("type") || hint.contains("fill") || hint.contains("input") {
      return .type
    }
    if hint.contains("key") || hint.contains("hotkey") || hint.contains("shortcut") {
      return .key
    }
    if hint.contains("scroll") || hint.contains("swipe") || hint.contains("drag") {
      return .scroll
    }
    if hint.contains("open_url") || hint.contains("navigate") || hint.contains("goto") || hint.contains("url") {
      return .navigate
    }
    return .generic
  }

  private static func extractAppName(payload: [String: Any]?) -> String? {
    let candidates: [String?] = [
      payload?["appName"] as? String,
      payload?["app_name"] as? String,
      payload?["windowTitle"] as? String,
      payload?["window_title"] as? String,
    ]
    for candidate in candidates {
      if let cleaned = sanitizeTarget(candidate) { return cleaned }
    }
    return nil
  }

  private static func extractTargetSummary(
    payload: [String: Any]?,
    detail: String?
  ) -> String? {
    let candidates: [String?] = [
      payload?["appName"] as? String,
      payload?["app_name"] as? String,
      payload?["windowTitle"] as? String,
      payload?["window_title"] as? String,
      payload?["target"] as? String,
      payload?["elementLabel"] as? String,
      payload?["label"] as? String,
      payload?["url"] as? String,
      payload?["title"] as? String,
    ]
    for candidate in candidates {
      guard let cleaned = sanitizeTarget(candidate) else { continue }
      return cleaned
    }
    if let detail = sanitizeTarget(detail),
      !detail.hasPrefix("proc_"),
      !detail.hasPrefix("mcp-call:"),
      !detail.hasPrefix("lightweight:"),
      !detail.hasPrefix("durable:")
    {
      return detail
    }
    return nil
  }

  private static func sanitizeTarget(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
      !trimmed.isEmpty
    else { return nil }
    let singleLine = trimmed.replacingOccurrences(of: "\n", with: " ")
    if singleLine.count <= maxTargetLength {
      return singleLine
    }
    return String(singleLine.prefix(maxTargetLength - 1)) + "…"
  }

  private static func extractNormalizedCoordinate(payload: [String: Any]?) -> NormalizedPoint? {
    guard let payload else { return nil }
    let coord = (payload["coordinate"] as? [String: Any])
      ?? (payload["point"] as? [String: Any])
      ?? payload
    guard let x = (coord["x"] as? NSNumber)?.doubleValue,
      let y = (coord["y"] as? NSNumber)?.doubleValue,
      x.isFinite, y.isFinite
    else { return nil }

    let width = (payload["viewportWidth"] as? NSNumber)?.doubleValue
      ?? (payload["width"] as? NSNumber)?.doubleValue
    let height = (payload["viewportHeight"] as? NSNumber)?.doubleValue
      ?? (payload["height"] as? NSNumber)?.doubleValue

    if x >= 0 && x <= 1 && y >= 0 && y <= 1 {
      return NormalizedPoint(x: x, y: y)
    }
    if let width, let height, width > 1, height > 1, x >= 0, y >= 0 {
      return NormalizedPoint(x: x / width, y: y / height)
    }
    return nil
  }

  private static func extractPreviewSource(payload: [String: Any]?) -> PreviewSource? {
    guard let payload else { return nil }
    let dataURLCandidates: [String?] = [
      payload["imageDataUrl"] as? String,
      payload["image_data_url"] as? String,
      payload["screenshotDataUrl"] as? String,
      payload["screenshot_data_url"] as? String,
      payload["dataUrl"] as? String,
      payload["previewDataUrl"] as? String,
    ]
    for candidate in dataURLCandidates {
      if let value = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
        value.hasPrefix("data:image/"),
        value.count <= maxDataURLBytes
      {
        return .dataURL(value)
      }
    }
    let pathCandidates: [String?] = [
      payload["screenshotPath"] as? String,
      payload["screenshot_path"] as? String,
      payload["imagePath"] as? String,
      payload["image_path"] as? String,
      payload["previewPath"] as? String,
      payload["path"] as? String,
    ]
    let imageExtensions = Set(["png", "jpg", "jpeg", "webp", "gif", "heic", "tiff"])
    for candidate in pathCandidates {
      if let value = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
        value.hasPrefix("/")
      {
        let ext = URL(fileURLWithPath: value).pathExtension.lowercased()
        if imageExtensions.contains(ext) {
          return .localFile(value)
        }
      }
    }
    return nil
  }
}
