import Foundation

func resolveLocalContextFileURL(rootPath: String?, relativePath: String) -> URL? {
  guard let rootPath, !rootPath.isEmpty,
    !relativePath.isEmpty, !relativePath.hasPrefix("/")
  else { return nil }
  let root = URL(fileURLWithPath: rootPath, isDirectory: true)
    .resolvingSymlinksInPath().standardizedFileURL
  var rootIsDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: root.path, isDirectory: &rootIsDirectory),
    rootIsDirectory.boolValue
  else { return nil }
  let candidate = root.appendingPathComponent(relativePath)
    .resolvingSymlinksInPath().standardizedFileURL
  let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
  guard candidate.path.hasPrefix(rootPrefix) else { return nil }
  var isDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDirectory),
    !isDirectory.boolValue
  else { return nil }
  return candidate
}

struct CodexModelOption: Equatable, Identifiable {
  let id: String
  let displayName: String
  let isDefault: Bool
}

struct CodexChatgptStatus: Equatable {
  let installed: Bool
  let signedIn: Bool
  let accountType: String?
  let email: String?
  let planType: String?
  let executable: String?
  var models: [CodexModelOption] = []
  var defaultModel: String? = nil
}
