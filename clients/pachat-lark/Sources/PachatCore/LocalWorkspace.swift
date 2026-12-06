import Foundation

struct LocalWorkspace: Codable {
  var chats: [Chat] = []
  var members: [String: [String]] = [:]
  var added: [String: [Message]] = [:]
  var pins: [String: Bool] = [:]
  var mutes: [String: Bool] = [:]
  var read: Set<String> = []
  var recalled: Set<String> = []
  var lastRoom: String?
}
