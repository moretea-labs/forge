import SwiftUI

/// Compact worktree isolation policy selector (`current` / `adaptive` / `isolated`)
/// backed directly by Forge Controller's `repository.source_policy` capability.
struct ProjectCheckoutPolicyStrip: View {
  let repoId: String
  let checkoutId: String

  @State private var currentMode: String?
  @State private var loading = false
  @State private var saving = false
  @State private var statusNote: String?
  @State private var statusIsError = false
  @Environment(\.forgeTheme) private var theme

  private enum PolicyOption: String, CaseIterable, Identifiable {
    case current
    case adaptive
    case isolated

    var id: String { rawValue }

    var label: String {
      switch self {
      case .current: return L10n.t("projectWorkspace.isolationCurrent")
      case .adaptive: return L10n.t("projectWorkspace.isolationAdaptive")
      case .isolated: return L10n.t("projectWorkspace.isolationIsolated")
      }
    }

    var hint: String {
      switch self {
      case .current: return L10n.t("projectWorkspace.isolationCurrentHint")
      case .adaptive: return L10n.t("projectWorkspace.isolationAdaptiveHint")
      case .isolated: return L10n.t("projectWorkspace.isolationIsolatedHint")
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text(L10n.t("projectWorkspace.isolationPolicy"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)

        if loading && currentMode == nil {
          ProgressView().controlSize(.mini)
        } else {
          HStack(spacing: 6) {
            ForEach(PolicyOption.allCases) { option in
              let selected = currentMode == option.rawValue
              if selected {
                Button(option.label) {
                  selectPolicy(option.rawValue)
                }
                .buttonStyle(.forgePrimary(size: .sm))
                .disabled(saving)
              } else {
                Button(option.label) {
                  selectPolicy(option.rawValue)
                }
                .buttonStyle(.forgeSecondary(size: .sm))
                .disabled(saving)
              }
            }
          }
        }

        if saving {
          ProgressView().controlSize(.mini)
        }
        Spacer(minLength: 0)
      }

      if let note = statusNote, !note.isEmpty {
        Text(
          statusIsError
            ? ForgeBridgeErrorLocalizer.presentableNotice(note).message
            : note
        )
          .font(.system(size: 11))
          .foregroundStyle(statusIsError ? theme.semantic.decision.color : theme.ink.tertiary.color)
          .lineLimit(2)
      } else if let mode = currentMode, let option = PolicyOption(rawValue: mode) {
        Text(option.hint)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(2)
      }
    }
    .task(id: "\(repoId):\(checkoutId)") {
      await loadPolicy()
    }
  }

  private func selectPolicy(_ mode: String) {
    guard !saving, mode != currentMode else { return }
    saving = true
    statusNote = nil
    statusIsError = false
    Task { @MainActor in
      defer { saving = false }
      do {
        let response = try await ForgeBridge.request(
          "set_repository_checkout_policy",
          [
            "repoId": repoId,
            "checkoutId": checkoutId,
            "checkoutPolicy": mode,
          ]
        )
        let confirmedMode = Self.extractPolicyMode(from: response) ?? mode
        currentMode = confirmedMode
        statusIsError = false
        statusNote = L10n.t("projectWorkspace.isolationSaved")
      } catch {
        statusIsError = true
        statusNote = L10n.t(
          "projectWorkspace.isolationSaveFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }
  }

  @MainActor
  private func loadPolicy() async {
    loading = true
    statusNote = nil
    statusIsError = false
    defer { loading = false }
    do {
      let response = try await ForgeBridge.request(
        "read_project_repository",
        ["repoId": repoId],
        bypassCache: true
      )
      currentMode = Self.extractPolicyMode(from: response) ?? "current"
    } catch {
      currentMode = currentMode ?? "current"
    }
  }

  static func extractPolicyMode(from payload: [String: Any]) -> String? {
    func modeFrom(_ sourcePolicy: [String: Any]) -> String? {
      if let mode = sourcePolicy["mode"] as? String, !mode.isEmpty {
        return mode == "canonical" ? "current" : mode
      }
      if let value = sourcePolicy["value"] as? [String: Any],
        let checkoutPolicy = value["checkoutPolicy"] as? [String: Any],
        let mode = checkoutPolicy["mode"] as? String, !mode.isEmpty
      {
        return mode == "canonical" ? "current" : mode
      }
      return nil
    }
    if let sourcePolicy = payload["sourcePolicy"] as? [String: Any],
      let mode = modeFrom(sourcePolicy)
    {
      return mode
    }
    if let data = payload["data"] as? [String: Any],
      let sourcePolicy = data["sourcePolicy"] as? [String: Any],
      let mode = modeFrom(sourcePolicy)
    {
      return mode
    }
    return nil
  }
}
