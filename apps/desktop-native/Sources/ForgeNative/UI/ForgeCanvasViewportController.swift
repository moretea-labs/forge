import AppKit
import SwiftUI

/// Shared viewport state controller for interactive desktop canvases (Task Tree & Workflow Flow).
@MainActor
final class ForgeCanvasViewportController: ObservableObject {
  @Published var zoom: CGFloat = 1.0
  @Published var offset: CGSize = .zero

  let minZoom: CGFloat
  let maxZoom: CGFloat

  var contentSize: CGSize = .zero
  var viewportSize: CGSize = .zero

  init(minZoom: CGFloat = 0.35, maxZoom: CGFloat = 2.2) {
    self.minZoom = minZoom
    self.maxZoom = maxZoom
  }

  func clampOffset(_ proposed: CGSize, zoom: CGFloat) -> CGSize {
    guard viewportSize.width > 0, viewportSize.height > 0,
      contentSize.width > 0, contentSize.height > 0
    else {
      return proposed
    }
    let scaledW = contentSize.width * zoom
    let scaledH = contentSize.height * zoom
    let marginX = min(160, viewportSize.width * 0.35)
    let marginY = min(140, viewportSize.height * 0.35)

    let minX = min(marginX, viewportSize.width - scaledW - marginX)
    let maxX = max(viewportSize.width - marginX, marginX)
    let minY = min(marginY, viewportSize.height - scaledH - marginY)
    let maxY = max(viewportSize.height - marginY, marginY)

    return CGSize(
      width: min(max(proposed.width, minX), maxX),
      height: min(max(proposed.height, minY), maxY)
    )
  }

  func pan(by delta: CGSize) {
    let proposed = CGSize(width: offset.width + delta.width, height: offset.height + delta.height)
    offset = clampOffset(proposed, zoom: zoom)
  }

  func zoom(to proposedZoom: CGFloat, around anchorInViewport: CGPoint) {
    let clamped = min(max(minZoom, proposedZoom), maxZoom)
    guard abs(clamped - zoom) > 0.0001 else { return }
    let worldX = (anchorInViewport.x - offset.width) / zoom
    let worldY = (anchorInViewport.y - offset.height) / zoom
    let nextOffset = CGSize(
      width: anchorInViewport.x - worldX * clamped,
      height: anchorInViewport.y - worldY * clamped
    )
    zoom = clamped
    offset = clampOffset(nextOffset, zoom: clamped)
  }

  func zoomIn() {
    let center = CGPoint(x: viewportSize.width * 0.5, y: viewportSize.height * 0.5)
    withAnimation(ForgeTheme.interactiveSpring) {
      zoom(to: zoom * 1.18, around: center)
    }
  }

  func zoomOut() {
    let center = CGPoint(x: viewportSize.width * 0.5, y: viewportSize.height * 0.5)
    withAnimation(ForgeTheme.interactiveSpring) {
      zoom(to: zoom / 1.18, around: center)
    }
  }

  func resetZoom() {
    let center = CGPoint(x: viewportSize.width * 0.5, y: viewportSize.height * 0.5)
    withAnimation(ForgeTheme.interactiveSpring) {
      zoom(to: 1.0, around: center)
    }
  }

  func fitToContent(padding: CGFloat = 36, animated: Bool = true) {
    guard viewportSize.width > 1, viewportSize.height > 1,
      contentSize.width > 1, contentSize.height > 1
    else { return }
    let availW = max(1, viewportSize.width - padding * 2)
    let availH = max(1, viewportSize.height - padding * 2)
    let fitScale = min(availW / contentSize.width, availH / contentSize.height)
    let targetZoom = min(max(minZoom, fitScale), 1.0)
    let targetOffset = CGSize(
      width: (viewportSize.width - contentSize.width * targetZoom) * 0.5,
      height: (viewportSize.height - contentSize.height * targetZoom) * 0.5
    )
    let apply = {
      self.zoom = targetZoom
      self.offset = targetOffset
    }
    if animated {
      withAnimation(ForgeTheme.interactiveSpring) { apply() }
    } else {
      apply()
    }
  }

  func center(on worldPoint: CGPoint, targetZoom: CGFloat? = nil, animated: Bool = true) {
    guard viewportSize.width > 1, viewportSize.height > 1 else { return }
    let z = min(max(minZoom, targetZoom ?? zoom), maxZoom)
    let proposed = CGSize(
      width: viewportSize.width * 0.5 - worldPoint.x * z,
      height: viewportSize.height * 0.5 - worldPoint.y * z
    )
    let apply = {
      self.zoom = z
      self.offset = self.clampOffset(proposed, zoom: z)
    }
    if animated {
      withAnimation(ForgeTheme.interactiveSpring) { apply() }
    } else {
      apply()
    }
  }
}
