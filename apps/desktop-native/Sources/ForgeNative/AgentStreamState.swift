import Combine
import Foundation

@MainActor
final class AgentStreamState: ObservableObject {
  @Published var liveActivity: AgentLiveActivity?
  // Transient model deltas. Only a finished turn becomes canonical thread history.
  @Published var streamedAnswer = ""
  @Published var streamedReasoning = ""

  func reset() {
    streamedAnswer = ""
    streamedReasoning = ""
    liveActivity = nil
  }

  func clearTransientText() {
    streamedAnswer = ""
    streamedReasoning = ""
  }
}

@MainActor
final class ForgeComposerState: ObservableObject {
  @Published var text = ""
  @Published private(set) var focusRequestToken: Int = 0

  func requestFocus() {
    focusRequestToken &+= 1
  }
}
