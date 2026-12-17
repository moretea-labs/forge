import CoreGraphics
import Foundation

enum ForgeSVGPathParser {
  static func append(d: String, to path: CGMutablePath) {
    let chars = Array(d.utf8)
    let count = chars.count
    var index = 0

    var current = CGPoint.zero
    var subpathStart = CGPoint.zero
    var lastControl: CGPoint?
    var lastCommand: UInt8 = 0

    func skipSeparators() {
      while index < count {
        let c = chars[index]
        if c == 32 || c == 9 || c == 10 || c == 13 || c == 44 {
          index += 1
        } else {
          break
        }
      }
    }

    func isCommand(_ c: UInt8) -> Bool {
      (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
    }

    func hasNumber() -> Bool {
      skipSeparators()
      guard index < count else { return false }
      let c = chars[index]
      return (c >= 48 && c <= 57) || c == 45 || c == 43 || c == 46
    }

    func readFlag() -> Bool {
      skipSeparators()
      guard index < count else { return false }
      let c = chars[index]
      index += 1
      return c == 49
    }

    func readNumber() -> CGFloat {
      skipSeparators()
      let start = index
      if index < count && (chars[index] == 45 || chars[index] == 43) {
        index += 1
      }
      var seenDot = false
      while index < count {
        let c = chars[index]
        if c >= 48 && c <= 57 {
          index += 1
        } else if c == 46 && !seenDot {
          seenDot = true
          index += 1
        } else {
          break
        }
      }
      if index < count && (chars[index] == 101 || chars[index] == 69) {
        index += 1
        if index < count && (chars[index] == 45 || chars[index] == 43) {
          index += 1
        }
        while index < count && chars[index] >= 48 && chars[index] <= 57 {
          index += 1
        }
      }
      guard index > start else { return 0 }
      let slice = String(decoding: chars[start..<index], as: UTF8.self)
      return CGFloat(Double(slice) ?? 0)
    }

    func appendArc(
      from p0: CGPoint,
      to p1: CGPoint,
      rx inRx: CGFloat,
      ry inRy: CGFloat,
      xAxisRotation: CGFloat,
      largeArc: Bool,
      sweep: Bool
    ) {
      guard p0 != p1 else { return }
      var rx = abs(inRx)
      var ry = abs(inRy)
      guard rx > 1e-6, ry > 1e-6 else {
        path.addLine(to: p1)
        return
      }

      let phi = xAxisRotation * .pi / 180.0
      let cosPhi = cos(phi)
      let sinPhi = sin(phi)

      let dx2 = (p0.x - p1.x) * 0.5
      let dy2 = (p0.y - p1.y) * 0.5
      let x1p = cosPhi * dx2 + sinPhi * dy2
      let y1p = -sinPhi * dx2 + cosPhi * dy2

      let x1p2 = x1p * x1p
      let y1p2 = y1p * y1p
      var rx2 = rx * rx
      var ry2 = ry * ry

      let lambda = x1p2 / rx2 + y1p2 / ry2
      if lambda > 1.0 {
        let scale = sqrt(lambda)
        rx *= scale
        ry *= scale
        rx2 = rx * rx
        ry2 = ry * ry
      }

      let num = max(0.0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2)
      let den = rx2 * y1p2 + ry2 * x1p2
      let factor = den > 1e-12 ? sqrt(num / den) : 0.0
      let sign: CGFloat = (largeArc == sweep) ? -1.0 : 1.0
      let cxp = sign * factor * (rx * y1p) / ry
      let cyp = sign * factor * -(ry * x1p) / rx

      let cx = cosPhi * cxp - sinPhi * cyp + (p0.x + p1.x) * 0.5
      let cy = sinPhi * cxp + cosPhi * cyp + (p0.y + p1.y) * 0.5

      func angle(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat {
        let dot = ux * vx + uy * vy
        let len = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy))
        let ratio = len > 1e-12 ? max(-1.0, min(1.0, dot / len)) : 1.0
        let ang = acos(ratio)
        return (ux * vy - uy * vx) < 0 ? -ang : ang
      }

      let ux = (x1p - cxp) / rx
      let uy = (y1p - cyp) / ry
      let vx = (-x1p - cxp) / rx
      let vy = (-y1p - cyp) / ry

      let theta1 = angle(1.0, 0.0, ux, uy)
      var dTheta = angle(ux, uy, vx, vy)
      if !sweep && dTheta > 0 {
        dTheta -= 2.0 * .pi
      } else if sweep && dTheta < 0 {
        dTheta += 2.0 * .pi
      }

      let segments = max(1, Int(ceil(abs(dTheta) / (.pi * 0.5))))
      let delta = dTheta / CGFloat(segments)

      func mapPoint(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(
          x: cx + cosPhi * (rx * x) - sinPhi * (ry * y),
          y: cy + sinPhi * (rx * x) + cosPhi * (ry * y)
        )
      }

      var t = theta1
      for _ in 0..<segments {
        let t2 = t + delta
        let alpha = (4.0 / 3.0) * tan(delta * 0.25)
        let cos1 = cos(t)
        let sin1 = sin(t)
        let cos2 = cos(t2)
        let sin2 = sin(t2)
        let c1 = mapPoint(cos1 - alpha * sin1, sin1 + alpha * cos1)
        let c2 = mapPoint(cos2 + alpha * sin2, sin2 - alpha * cos2)
        let end = mapPoint(cos2, sin2)
        path.addCurve(to: end, control1: c1, control2: c2)
        t = t2
      }
    }

    while index < count {
      skipSeparators()
      guard index < count else { break }
      let iterStart = index

      var cmd: UInt8
      if isCommand(chars[index]) {
        cmd = chars[index]
        index += 1
      } else {
        cmd = lastCommand
      }

      switch cmd {
      case 77, 109:  // M, m
        var first = true
        while hasNumber() {
          let x = readNumber()
          let y = readNumber()
          let pt = (cmd == 109) ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          if first {
            path.move(to: pt)
            subpathStart = pt
            first = false
          } else {
            path.addLine(to: pt)
          }
          current = pt
          lastControl = nil
        }
        lastCommand = (cmd == 109) ? 108 : 76

      case 76, 108:  // L, l
        while hasNumber() {
          let x = readNumber()
          let y = readNumber()
          let pt = (cmd == 108) ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addLine(to: pt)
          current = pt
          lastControl = nil
        }
        lastCommand = cmd

      case 72, 104:  // H, h
        while hasNumber() {
          let x = readNumber()
          let nx = (cmd == 104) ? current.x + x : x
          let pt = CGPoint(x: nx, y: current.y)
          path.addLine(to: pt)
          current = pt
          lastControl = nil
        }
        lastCommand = cmd

      case 86, 118:  // V, v
        while hasNumber() {
          let y = readNumber()
          let ny = (cmd == 118) ? current.y + y : y
          let pt = CGPoint(x: current.x, y: ny)
          path.addLine(to: pt)
          current = pt
          lastControl = nil
        }
        lastCommand = cmd

      case 67, 99:  // C, c
        while hasNumber() {
          let x1 = readNumber()
          let y1 = readNumber()
          let x2 = readNumber()
          let y2 = readNumber()
          let x = readNumber()
          let y = readNumber()
          let rel = (cmd == 99)
          let c1 = rel ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
          let c2 = rel ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
          let pt = rel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addCurve(to: pt, control1: c1, control2: c2)
          current = pt
          lastControl = c2
        }
        lastCommand = cmd

      case 83, 115:  // S, s
        while hasNumber() {
          let x2 = readNumber()
          let y2 = readNumber()
          let x = readNumber()
          let y = readNumber()
          let rel = (cmd == 115)
          let c1: CGPoint
          if let lc = lastControl,
            lastCommand == 67 || lastCommand == 99 || lastCommand == 83 || lastCommand == 115
          {
            c1 = CGPoint(x: 2 * current.x - lc.x, y: 2 * current.y - lc.y)
          } else {
            c1 = current
          }
          let c2 = rel ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
          let pt = rel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addCurve(to: pt, control1: c1, control2: c2)
          current = pt
          lastControl = c2
        }
        lastCommand = cmd

      case 81, 113:  // Q, q
        while hasNumber() {
          let x1 = readNumber()
          let y1 = readNumber()
          let x = readNumber()
          let y = readNumber()
          let rel = (cmd == 113)
          let c1 = rel ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
          let pt = rel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addQuadCurve(to: pt, control: c1)
          current = pt
          lastControl = c1
        }
        lastCommand = cmd

      case 84, 116:  // T, t
        while hasNumber() {
          let x = readNumber()
          let y = readNumber()
          let rel = (cmd == 116)
          let c1: CGPoint
          if let lc = lastControl,
            lastCommand == 81 || lastCommand == 113 || lastCommand == 84 || lastCommand == 116
          {
            c1 = CGPoint(x: 2 * current.x - lc.x, y: 2 * current.y - lc.y)
          } else {
            c1 = current
          }
          let pt = rel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addQuadCurve(to: pt, control: c1)
          current = pt
          lastControl = c1
        }
        lastCommand = cmd

      case 65, 97:  // A, a
        while hasNumber() {
          let rx = readNumber()
          let ry = readNumber()
          let rot = readNumber()
          let largeArc = readFlag()
          let sweep = readFlag()
          let x = readNumber()
          let y = readNumber()
          let rel = (cmd == 97)
          let pt = rel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          appendArc(
            from: current, to: pt, rx: rx, ry: ry, xAxisRotation: rot, largeArc: largeArc,
            sweep: sweep)
          current = pt
          lastControl = nil
        }
        lastCommand = cmd

      case 90, 122:  // Z, z
        path.closeSubpath()
        current = subpathStart
        lastControl = nil
        lastCommand = cmd

      default:
        index += 1
      }

      if index == iterStart {
        index += 1
      }
    }
  }
}
