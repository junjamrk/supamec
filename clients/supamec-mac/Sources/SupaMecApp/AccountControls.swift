import Foundation
import SupaMecClient

struct AccountStatus: Decodable {
  let userId: String?
  let signedIn: Bool
  let loginPending: Bool
  let loginFailed: Bool
  let feed: String
}
struct HistoryPage: Decodable {
  let messages: [Message]
  let remote: Bool
  let anchored: Bool?
  let remoteFirst: Int?
  let remoteLast: Int?
}
struct DesktopError: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}
struct StreamEvent {
  let type: String
  let data: Data
}

struct AccountControls {
  var unavailable: Error { CoreHostWorkspace.connectionError }
  func status() async throws -> AccountStatus { throw unavailable }
  func login() async throws { throw unavailable }
  func qr() async throws -> Data { throw unavailable }
  func chats() async throws -> [Chat] { throw unavailable }
  func groups(_ text: String) async throws -> [Chat] { throw unavailable }
  func history(_ chat: String, start: Int? = nil) async throws -> HistoryPage { throw unavailable }
  func events(_ receive: @escaping (StreamEvent) async -> Void) async throws { throw unavailable }
}
