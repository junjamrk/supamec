import SwiftUI

struct SourceAnchor: Decodable, Equatable {
  let event: String
  let stream: String
  var evidenceRef: String? = nil
}
public struct SourceMessage: Decodable, Identifiable {
  public let id, stream, author, name, role, text: String
  public let own: Bool
  public let at: Int64
}
struct SourceWindow: Decodable {
  struct Gap: Decodable { let from, to: String }
  struct Related: Decodable { let decisions: [Int]; var obligations: [String]? = nil }
  let stream, event, focus, owner, title: String
  let before, after: String?
  let checkedAt: Int64
  let items: [SourceMessage]
  let gaps: [Gap]
  let related: Related
}
