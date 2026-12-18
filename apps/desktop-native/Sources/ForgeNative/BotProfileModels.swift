import Foundation

struct ForgeBotProfile: Codable, Identifiable, Equatable, Sendable {
  static let defaultName = "mocha"
  static let defaultId = "bot-default"
  var id: String = UUID().uuidString
  var name: String
  var mascotStyleRaw: String = ForgeBotMascotStyle.classicBot.rawValue
  var roleSummary: String? = nil
  var systemInstructions: String? = nil
  var expertise: [String: ForgeExpertise.Preference]? = nil
  var defaultProvider: String? = nil
  var defaultModel: String? = nil
  var defaultRepoId: String? = nil
  var boundWorkspaceIds: [String]? = nil
  var createdAt: Date = Date()
  var updatedAt: Date = Date()

  var mascotStyle: ForgeBotMascotStyle {
    ForgeBotMascotStyle(rawValue: mascotStyleRaw) ?? .classicBot
  }

  var isDefault: Bool {
    id == Self.defaultId
  }
}
