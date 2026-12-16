import SwiftUI

/// Unified truthful data-status banner shared across Tasks, Activity, and Inbox.
/// Never conflates first load, background refresh, stale cached data, and empty results.
struct DataLoadStatusBanner: View {
  let isLoading: Bool
  let hasCachedData: Bool
  let errorMessage: String?
  let lastLoadedAt: Date?
  var resourceLabel: String = "最新进度"
  let onRetry: () -> Void
  var onInspectConnection: (() -> Void)? = nil

  @Environment(\.forgeTheme) private var theme
  @State private var showDiagnostics = false

  var body: some View {
    if let errorMessage, !errorMessage.isEmpty {
      errorBanner(errorMessage)
    } else if isLoading && hasCachedData {
      refreshingBanner
    }
  }

  private var refreshingBanner: some View {
    HStack(spacing: 8) {
      ProgressView().controlSize(.small)
      Text("正在更新\(resourceLabel)…")
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.secondary.color)
      if let lastLoadedAt {
        Text("上次更新于 \(TaskRelativeTimeFormatter.clockTime(for: lastLoadedAt))")
          .font(.system(size: 11.5).monospacedDigit())
          .foregroundStyle(theme.ink.tertiary.color)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.65),
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  private func errorBanner(_ rawError: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 10) {
        ForgeIcon(.alertTriangle, size: 14)
          .foregroundStyle(theme.semantic.decision.color)
          .padding(.top, 2)
        VStack(alignment: .leading, spacing: 3) {
          Text("暂时无法获取\(resourceLabel)")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(staleExplanation)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer(minLength: 8)
        HStack(spacing: 6) {
          Button("重试", action: onRetry)
            .buttonStyle(.forgeSecondary(size: .sm))
            .disabled(isLoading)
          if let onInspectConnection {
            Button("查看连接状态", action: onInspectConnection)
              .buttonStyle(.forgeSecondary(size: .sm))
          }
        }
      }

      Button {
        withAnimation(.easeOut(duration: 0.14)) { showDiagnostics.toggle() }
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(showDiagnostics ? .chevronDown : .chevronRight, size: 11)
          Text("诊断详情")
            .font(.system(size: 11.5))
        }
        .foregroundStyle(theme.ink.tertiary.color)
      }
      .buttonStyle(.plain)

      if showDiagnostics {
        Text(rawError)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .textSelection(.enabled)
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            theme.surfaces.controlSecondary.color.opacity(0.6),
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(
      theme.semantic.decision.color.opacity(0.08),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
        .strokeBorder(theme.semantic.decision.color.opacity(0.24), lineWidth: 1)
    )
  }

  private var staleExplanation: String {
    if hasCachedData, let lastLoadedAt {
      return "上次更新于 \(TaskRelativeTimeFormatter.clockTime(for: lastLoadedAt))，当前显示的是上次成功读取的数据。"
    }
    if hasCachedData {
      return "当前显示的是上次成功读取的数据。"
    }
    return "请检查本地连接或稍后重试，不会显示伪造的空计数。"
  }
}

/// First-load placeholder that never shows a misleading "0" count.
struct ForgeTruthfulLoadingView: View {
  let title: String
  var detail: String = "正在向 Forge 核对最新状态…"
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(spacing: 10) {
      ProgressView().controlSize(.regular)
      Text(title)
        .font(.system(size: 13.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
      Text(detail)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.secondary.color)
    }
    .frame(maxWidth: .infinity, minHeight: 200)
  }
}

/// Distinguishes filter-no-match (with clear-filter button) from genuine empty state.
struct ForgeTruthfulEmptyStateView: View {
  let icon: ForgeLucideIcon
  let title: String
  let message: String
  var primaryActionTitle: String? = nil
  var primaryAction: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(spacing: 10) {
      ForgeIcon(icon, size: 22)
        .foregroundStyle(theme.ink.tertiary.color)
      Text(title)
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
      Text(message)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 360)
      if let primaryActionTitle, let primaryAction {
        Button(primaryActionTitle, action: primaryAction)
          .buttonStyle(.forgeSecondary(size: .sm))
          .padding(.top, 2)
      }
    }
    .frame(maxWidth: .infinity, minHeight: 200)
    .padding(20)
  }
}
