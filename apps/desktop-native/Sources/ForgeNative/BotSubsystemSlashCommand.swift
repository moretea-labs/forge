import ForgeExtensionHost
import Foundation

extension NativeWorkspace {
  /// Handles `/subs` and `/subs(<query>)` / `/subs <query>` to quickly launch an enabled subsystem.
  func handleSubsSlashCommand(_ trimmed: String) -> Bool {
    let lower = trimmed.lowercased()
    guard lower == "/subs" || lower.hasPrefix("/subs ") || lower.hasPrefix("/subs(") else {
      return false
    }
    let rawArg = String(trimmed.dropFirst(5))
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "()（）"))
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let enabledSubs = extensionHost.entries.filter { $0.kind == .subsystem && $0.enabled }
    if !rawArg.isEmpty {
      if let target = enabledSubs.first(where: {
        $0.id.localizedCaseInsensitiveContains(rawArg)
          || $0.title.localizedCaseInsensitiveContains(rawArg)
      }) {
        draft = ""
        NotificationCenter.default.post(name: .forgeOpenSubsystem, object: target.id)
        return true
      }
    } else if enabledSubs.count == 1, let only = enabledSubs.first {
      draft = ""
      NotificationCenter.default.post(name: .forgeOpenSubsystem, object: only.id)
      return true
    }
    return false
  }
}
