import Foundation

enum ForgeClientBrowserPreferenceStore {
  static var defaultURL: URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge/runtime/client-browser-preference.json")
  }

  static func write(
    _ enabled: Bool,
    to url: URL = defaultURL,
    fileManager: FileManager = .default
  ) throws {
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let data = try JSONSerialization.data(withJSONObject: ["preferClientWebView": enabled])
    try data.write(to: url, options: .atomic)
  }
}
