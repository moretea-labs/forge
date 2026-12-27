import SwiftUI

struct ReleaseSprintControl: View {
  let repo: String
  let requirement: String
  let canStart: Bool
  var transport: RuntimeBotControlStore.Transport = RuntimeBotControlStore.defaultTransport
  @State private var policy: ReleaseBinding?
  @State private var pendingRequirement: String?
  @State private var error: String?
  @State private var confirming = false

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let policy, policy.target == requirement || (policy.target == nil && canStart) {
        ReleaseSprintRow(mode: policy.mode) { confirming = true }
          .disabled(pendingRequirement == requirement)
          .confirmationDialog(
            ReleaseBinding.text(policy.target == nil ? "confirmStart" : "confirmStop"),
            isPresented: $confirming, titleVisibility: .visible
          ) {
            Button(ReleaseBinding.text(policy.target == nil ? "start" : "stop")) {
              Task { await request(change: policy) }
            }
          }
      } else if let target = policy?.target {
        Text(ReleaseBinding.text("bound") + " " + target)
          .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
      }
      if let error {
        Text(ForgeBridgeErrorLocalizer.presentableNotice(error).message)
          .font(.caption).foregroundStyle(.red)
        Button(L10n.t("task.action.retry")) { Task { await request() } }
      }
    }
    .task(id: repo) { await request() }
  }

  @MainActor private func request(change: ReleaseBinding? = nil) async {
    guard pendingRequirement != requirement else { return }
    pendingRequirement = requirement
    defer { pendingRequirement = nil }
    error = nil
    do {
      let args = change?.arguments(repo: repo, requirement: requirement) ?? ["repo_id": repo]
      let response = try await transport(
        change == nil ? "get_repo_policy" : "set_repo_policy", args)
      policy = try ReleaseBinding(response)
    } catch {
      self.error = ReleaseBinding.text("failed") + " " + ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }
}

struct ReleaseSprintRow: View {
  let mode: String
  let action: () -> Void
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack {
        label.fixedSize()
        Spacer()
        button.fixedSize()
      }
      VStack(alignment: .leading, spacing: 6) {
        label
        button
      }
    }
  }
  private var label: some View {
    HStack(spacing: 5) {
      ForgeIcon(.listChecks, size: ForgeRhythm.compactIconSize)
      Text(ReleaseBinding.text(mode))
    }
    .font(.callout)
  }
  private var button: some View {
    Button(ReleaseBinding.text(mode == "development" ? "start" : "stop"), action: action)
      .controlSize(.small)
  }
}

struct ReleaseBinding {
  let target: String?
  let enforcement: String
  let mode: String

  init(_ payload: [String: Any]) throws {
    let data = payload["data"] as? [String: Any] ?? payload
    guard data["supportsRelease"] as? Bool == true else { throw CocoaError(.featureUnsupported) }
    let policy = data["policy"] as? [String: Any]
    target = policy?["releaseRequirementId"] as? String
    enforcement = policy?["enforcementMode"] as? String ?? "advisory"
    mode = (data["release"] as? [String: Any])?["mode"] as? String ?? "development"
  }

  func arguments(repo: String, requirement: String) -> [String: Any] {
    [
      "repo_id": repo, "enforcement_mode": enforcement,
      "expected_release_requirement_id": target as Any? ?? NSNull(),
      "release_requirement_id": target == nil ? requirement as Any : NSNull(),
    ]
  }

  static func text(_ key: String) -> String {
    L10n.releaseText(key)
  }
}
