import SwiftUI

/// Inline Process Runtime controls inside `BotInspectorPanel` for live/recent process handles:
/// lets users inspect bounded stdout/stderr tail (`runtime_process_logs`) and cancel running processes (`runtime_process_cancel`).
struct BotInspectorProcessControlRow: View {
  let processId: String
  let repoId: String?
  let status: String

  @State private var logsExpanded = false
  @State private var loadingLogs = false
  @State private var cancelling = false
  @State private var cancelled = false
  @State private var logOutput: String?
  @State private var statusMessage: String?
  @State private var statusIsError = false
  @Environment(\.forgeTheme) private var theme

  private var isRunning: Bool {
    !cancelled && (status == "running" || status == "output")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Button(logsExpanded ? L10n.t("botInspector.processHideLogs") : L10n.t("botInspector.processViewLogs")) {
          toggleLogs()
        }
        .buttonStyle(.forgeGhost)
        .disabled(loadingLogs)

        if isRunning {
          Button(cancelling ? L10n.t("botInspector.processCancelling") : L10n.t("botInspector.processCancel")) {
            requestCancellation()
          }
          .buttonStyle(.forgeGhost)
          .disabled(cancelling)
        }

        if loadingLogs || cancelling {
          ProgressView().controlSize(.mini)
        }
        Spacer(minLength: 0)
      }

      if let message = statusMessage, !message.isEmpty {
        Text(message)
          .font(.system(size: 10.5))
          .foregroundStyle(statusIsError ? theme.semantic.failed.color : theme.ink.secondary.color)
          .lineLimit(2)
      }

      if logsExpanded {
        let displayText = (logOutput?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
          ? (logOutput ?? "")
          : L10n.t("botInspector.processNoLogs")
        ForgeScrollView {
          Text(displayText)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 140)
        .padding(8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
      }
    }
    .padding(.top, 4)
  }

  private func toggleLogs() {
    if logsExpanded {
      logsExpanded = false
      return
    }
    logsExpanded = true
    fetchLogs()
  }

  private func fetchLogs() {
    guard !loadingLogs else { return }
    loadingLogs = true
    statusMessage = nil
    statusIsError = false
    Task { @MainActor in
      defer { loadingLogs = false }
      var args: [String: Any] = ["processId": processId, "maxBytes": 8192]
      if let repoId, !repoId.isEmpty {
        args["repoId"] = repoId
      }
      do {
        let response = try await ForgeBridge.request("runtime_process_logs", args, bypassCache: true)
        logOutput = Self.formatLogOutput(from: response)
      } catch {
        statusIsError = true
        statusMessage = L10n.t(
          "botInspector.processLogsFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }
  }

  private func requestCancellation() {
    guard !cancelling else { return }
    cancelling = true
    statusMessage = nil
    statusIsError = false
    Task { @MainActor in
      defer { cancelling = false }
      var args: [String: Any] = ["processId": processId]
      if let repoId, !repoId.isEmpty {
        args["repoId"] = repoId
      }
      do {
        let response = try await ForgeBridge.request("runtime_process_cancel", args, bypassCache: true)
        let container = (response["data"] as? [String: Any]) ?? response
        let confirmedCancelled = (container["cancelled"] as? Bool) ?? (response["cancelled"] as? Bool) ?? false
        if confirmedCancelled {
          cancelled = true
          statusIsError = false
          statusMessage = L10n.t("botInspector.processCancelled")
        } else {
          statusIsError = true
          statusMessage = L10n.t("botInspector.processCancelUnconfirmed")
        }
      } catch {
        statusIsError = true
        statusMessage = L10n.t(
          "botInspector.processCancelFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }
  }

  static func formatLogOutput(from payload: [String: Any]) -> String {
    let container = (payload["data"] as? [String: Any]) ?? payload
    let stdout = (container["stdoutTail"] as? String) ?? (container["stdout"] as? String) ?? ""
    let stderr = (container["stderrTail"] as? String) ?? (container["stderr"] as? String) ?? ""
    let trimmedOut = stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedErr = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedOut.isEmpty && !trimmedErr.isEmpty {
      return "\(trimmedOut)\n\n[stderr]\n\(trimmedErr)"
    }
    return trimmedOut.isEmpty ? trimmedErr : trimmedOut
  }
}
