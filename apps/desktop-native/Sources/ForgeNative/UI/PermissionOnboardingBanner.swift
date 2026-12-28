import AppKit
import SwiftUI

/// Compact inline onboarding strip for missing Computer Use macOS permissions.
/// Supports direct drag-to-Settings when running from a .app bundle, Reveal-in-Finder
/// fallback otherwise, and one-click relaunch guidance for Screen Recording toggles.
struct ComputerUsePermissionBanner: View {
  @ObservedObject var permissionMonitor: MacOSPermissionMonitor
  @Environment(\.forgeTheme) private var theme

  init(permissionMonitor: MacOSPermissionMonitor? = nil) {
    self._permissionMonitor = ObservedObject(wrappedValue: permissionMonitor ?? .shared)
  }

  var body: some View {
    let missing = permissionMonitor.snapshot.missingComputerUsePermissions
    if !missing.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          ForgeIcon(systemName: "hand.raised", size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
          Text(L10n.t("settings.permissions.macos.inlineMissingTitle"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer(minLength: 4)
          if permissionMonitor.isRunningFromAppBundle {
            ForgeAppDragPill(permissionMonitor: permissionMonitor, accessibilityId: "computerUse.permissions.drag")
          } else {
            Button(L10n.t("settings.permissions.macos.revealInFinder")) {
              permissionMonitor.revealAppInFinder()
            }
            .buttonStyle(.forgeGhost)
            .accessibilityIdentifier("computerUse.permissions.reveal")
          }
        }

        HStack(spacing: 6) {
          ForEach(missing, id: \.self) { kind in
            Button(L10n.t("settings.permissions.macos.openKindSettings", L10n.t(kind.titleKey))) {
              permissionMonitor.openSystemSettings(for: kind)
            }
            .buttonStyle(.forgeSecondary)
            .accessibilityIdentifier("computerUse.permissions.open.\(kind.settingsPane)")
          }
          Spacer(minLength: 4)
        }

        if permissionMonitor.needsScreenRecordingRelaunchHint {
          ScreenRecordingRelaunchRow(permissionMonitor: permissionMonitor)
        }
      }
      .padding(8)
      .background(
        theme.semantic.decision.color.opacity(0.08),
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .strokeBorder(theme.semantic.decision.color.opacity(0.28), lineWidth: 0.75)
      )
      .accessibilityIdentifier("computerUse.permissions.inlineBanner")
      .onAppear {
        _ = permissionMonitor.refresh()
        permissionMonitor.startPollingIfNeeded()
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        _ = permissionMonitor.refresh()
      }
    }
  }
}

/// Reusable drag-to-Settings chip showing the real Forge app icon when packaged as a .app bundle.
struct ForgeAppDragPill: View {
  let permissionMonitor: MacOSPermissionMonitor
  var accessibilityId: String = "settings.permissions.macos.drag"
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if permissionMonitor.isRunningFromAppBundle {
      HStack(spacing: 5) {
        Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath))
          .resizable()
          .frame(width: 15, height: 15)
        Text(L10n.t("settings.permissions.macos.dragToSettings"))
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(
        theme.surfaces.controlSecondary.color,
        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, style: StrokeStyle(lineWidth: 0.75, dash: [3, 2]))
      )
      .help(L10n.t("settings.permissions.macos.dragHelp"))
      .onDrag {
        NSItemProvider(object: Bundle.main.bundleURL as NSURL)
      }
      .accessibilityIdentifier(accessibilityId)
    }
  }
}

/// Calm relaunch callout shown after opening Screen Recording settings while macOS still reports missing.
struct ScreenRecordingRelaunchRow: View {
  let permissionMonitor: MacOSPermissionMonitor
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    HStack(spacing: 8) {
      ForgeIcon(systemName: "arrow.clockwise.circle", size: 11.5)
        .foregroundStyle(theme.semantic.decision.color)
      Text(L10n.t("settings.permissions.macos.screenRecordingRelaunchHint"))
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.secondary.color)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      if permissionMonitor.isRunningFromAppBundle {
        Button(L10n.t("settings.permissions.macos.relaunchNow")) {
          permissionMonitor.relaunchApplication()
        }
        .buttonStyle(.forgeSecondary)
        .accessibilityIdentifier("settings.permissions.macos.relaunch")
      }
    }
    .padding(.top, 2)
  }
}
